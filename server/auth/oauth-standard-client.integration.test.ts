import { createHash } from 'node:crypto'
import { AuthorizationScope } from '@shared/authorization'
import { WORKSPACE_AUTHORIZATION_DETAIL_TYPE } from '@shared/oauth'
import { oauthGrantListSchema } from '@shared/schemas'
import { deriveDpopAth } from 'better-auth/oauth2'
import { eq, sql } from 'drizzle-orm'
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { S3Service } from '../adapters/gateways/s3.js'
import * as authSchema from '../db/auth-schema.js'
import { createTestApp as createIsolatedApp } from '../test/setup.js'

// All these databases serve one issuer URL. Keep its signing keys stable across
// cases because the resource server caches the public key set by URL.
let issuerKeys: (typeof authSchema.jwks.$inferSelect)[] | undefined
async function createTestApp() {
  const ctx = await createIsolatedApp()
  if (!issuerKeys) {
    await ctx.auth.api.getJwks()
    issuerKeys = await ctx.db.select().from(authSchema.jwks)
  } else {
    await ctx.db.insert(authSchema.jwks).values(issuerKeys)
  }
  return ctx
}

type TestCtx = Awaited<ReturnType<typeof createTestApp>>

const ORIGIN = 'http://localhost:3000'
const API = `${ORIGIN}/api`
const TOKEN_ENDPOINT = `${ORIGIN}/api/auth/oauth2/token`
const REDIRECT_URI = 'https://client.example.com/oauth/callback'
const API_SCOPES = 'objects:read objects:create'

beforeEach(() => {
  vi.spyOn(S3Service.prototype, 'presignUpload').mockResolvedValue('https://presigned-upload.example.com')
  vi.spyOn(S3Service.prototype, 'presignDownload').mockResolvedValue('https://presigned-download.example.com')
  vi.spyOn(S3Service.prototype, 'headObject').mockResolvedValue({ size: 100, contentType: 'text/plain', etag: 'abc' })
  vi.spyOn(S3Service.prototype, 'completeMultipartUpload').mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function insertStorage(ctx: TestCtx) {
  const now = Date.now()
  await ctx.db.run(sql`
    INSERT OR IGNORE INTO storages (id, bucket, endpoint, region, access_key, secret_key, file_path, custom_host, capacity, used, status, created_at, updated_at)
    VALUES ('St1', 'test-bucket', 'https://s3.amazonaws.com', 'us-east-1', 'AK', 'SK', '', '', 0, 0, 'active', ${now}, ${now})
  `)
}

async function signUpUser(ctx: TestCtx, email: string) {
  const response = await ctx.app.request('/api/auth/sign-up/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'OAuth User', email, password: 'password123456' }),
  })
  const body = (await response.clone().json()) as { user: { id: string } }
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';', 1)[0])
    .join('; ')
  const rows = await ctx.db
    .select({ id: authSchema.organization.id, metadata: authSchema.organization.metadata })
    .from(authSchema.member)
    .innerJoin(authSchema.organization, eq(authSchema.organization.id, authSchema.member.organizationId))
    .where(eq(authSchema.member.userId, body.user.id))
  const workspaceId = rows.find((row) => row.metadata?.includes('"personal"'))?.id
  if (!workspaceId) throw new Error('personal workspace missing')
  return { userId: body.user.id, cookie, workspaceId }
}

async function createTeamWorkspace(ctx: TestCtx, cookie: string, name: string): Promise<string> {
  const response = await ctx.app.request('/api/auth/organization/create', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, slug: `${name.toLowerCase().replace(/\W+/g, '-')}-${Date.now()}` }),
  })
  const body = (await response.json()) as { id: string }
  expect(response.status, JSON.stringify(body)).toBe(200)
  return body.id
}

async function register(ctx: TestCtx, metadata: Record<string, unknown>) {
  const response = await ctx.app.request(`${ORIGIN}/api/auth/oauth2/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Standard Web Client',
      redirect_uris: [REDIRECT_URI],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
      ...metadata,
    }),
  })
  const body = (await response.json()) as {
    client_id: string
    client_secret: string
    scope: string
    registration_access_token: string
    registration_client_uri: string
  }
  expect(response.status, JSON.stringify(body)).toBe(201)
  return {
    ...body,
    basic: `Basic ${Buffer.from(`${body.client_id}:${body.client_secret}`).toString('base64')}`,
  }
}

type Client = Awaited<ReturnType<typeof register>>

async function authorize(ctx: TestCtx, client: Client, cookie: string, params: Record<string, string>) {
  const verifier = `verifier-${crypto.randomUUID()}-with-sufficient-entropy`
  const query = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    state: 'standard-client',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    ...params,
  })
  const response = await ctx.app.request(`${ORIGIN}/api/auth/oauth2/authorize?${query}`, {
    headers: { Cookie: cookie, Origin: ORIGIN },
  })
  const location = response.headers.get('location') ?? ''
  expect(response.status, location).toBe(302)
  return { verifier, location }
}

async function consent(ctx: TestCtx, cookie: string, location: string, workspaceIds: string[]) {
  expect(location).toMatch(/^\/oauth\/consent\?/)
  return ctx.app.request(`${ORIGIN}/api/oauth-consent`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ accept: true, oauthQuery: location.slice(location.indexOf('?') + 1), workspaceIds }),
  })
}

function redeemCode(ctx: TestCtx, client: Client, callbackUrl: string, verifier: string) {
  return ctx.app.request(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { Authorization: client.basic, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: new URL(callbackUrl).searchParams.get('code')!,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    }).toString(),
  })
}

async function exchangeCode(ctx: TestCtx, client: Client, callbackUrl: string, verifier: string) {
  const response = await redeemCode(ctx, client, callbackUrl, verifier)
  const body = (await response.json()) as TokenResponse
  expect(response.status, JSON.stringify(body)).toBe(200)
  return body
}

type TokenResponse = {
  access_token: string
  refresh_token?: string
  token_type: string
  authorization_details?: Array<{ type: string; identifier?: string }>
}

async function refresh(ctx: TestCtx, client: Client, refreshToken: string) {
  return ctx.app.request(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { Authorization: client.basic, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString(),
  })
}

// The resource server fetches the issuer's JWKS over HTTP; serve it from this in-memory app.
function serveJwks(ctx: TestCtx) {
  const getJwks = ctx.auth.api.getJwks
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url === `${ORIGIN}/api/auth/jwks`) return Response.json(await getJwks())
      throw new Error(`Unexpected fetch: ${url}`)
    }),
  )
}

async function connectStandardClient(ctx: TestCtx, scope = `openid offline_access ${API_SCOPES}`) {
  serveJwks(ctx)
  const user = await signUpUser(ctx, `standard-${crypto.randomUUID()}@example.com`)
  const client = await register(ctx, { scope })
  const { verifier, location } = await authorize(ctx, client, user.cookie, { scope })
  const consented = await consent(ctx, user.cookie, location, [user.workspaceId])
  const consentBody = (await consented.json()) as { url: string }
  expect(consented.status, JSON.stringify(consentBody)).toBe(200)
  const tokens = await exchangeCode(ctx, client, consentBody.url, verifier)
  return { user, client, tokens }
}

function workspaceDetails(identifier: string) {
  return JSON.stringify([{ type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier }])
}

function bearer(token: string, extra: Record<string, string> = {}) {
  return { Authorization: `Bearer ${token}`, ...extra }
}

describe('Standard OAuth clients call the API with Bearer tokens', () => {
  it('reads the object feed with a workspace-bound read-only OAuth grant', async () => {
    const ctx = await createTestApp()
    const { user, tokens } = await connectStandardClient(ctx, AuthorizationScope.OBJECTS_READ)
    const headers = bearer(tokens.access_token)
    const first = await ctx.app.request(`${API}/object-changes`, { headers })
    expect(first.status).toBe(200)
    const { nextCheckpoint } = (await first.json()) as { nextCheckpoint: string }
    const folder = await ctx.deps.matter.create({
      orgId: user.workspaceId,
      name: 'Indexed folder',
      type: 'folder',
      dirtype: 1,
      status: 'active',
      storageId: 'St1',
      object: '',
    })
    const poll = await ctx.app.request(`${API}/object-changes?pageToken=${encodeURIComponent(nextCheckpoint)}`, {
      headers,
    })
    expect(poll.status).toBe(200)
    expect(await poll.json()).toMatchObject({ items: [{ id: folder.id, object: { name: folder.name } }] })
    const write = await ctx.app.request(`${API}/objects/${folder.id}`, { method: 'DELETE', headers })
    expect(write.status).toBe(403)
  })

  it('lets an ordinary authorization-code client use the objects API with a Bearer token [spec: oauth-server/standard-client-bearer]', async () => {
    const ctx = await createTestApp()
    await insertStorage(ctx)
    const { user, tokens } = await connectStandardClient(ctx)

    expect(tokens.token_type).toBe('Bearer')
    expect(tokens.authorization_details).toEqual([
      { type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier: user.workspaceId },
    ])
    const claims = decodeJwt(tokens.access_token)
    expect(claims.aud).toEqual(expect.arrayContaining([API]))
    expect(claims.cnf).toBeUndefined()

    const list = await ctx.app.request(`${API}/objects`, { headers: bearer(tokens.access_token) })
    expect(list.status, await list.clone().text()).toBe(200)

    const created = await ctx.app.request(`${API}/objects`, {
      method: 'POST',
      headers: bearer(tokens.access_token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ name: 'oauth.txt', type: 'text/plain', size: 100, parent: '', dirtype: 0 }),
    })
    const draft = (await created.json()) as { id: string; upload: { sessionId: string } }
    expect(created.status, JSON.stringify(draft)).toBe(201)

    const parts = await ctx.app.request(`${API}/objects/${draft.id}/uploads/${draft.upload.sessionId}/parts`, {
      method: 'POST',
      headers: bearer(tokens.access_token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ partNumbers: [1] }),
    })
    expect(parts.status, await parts.clone().text()).toBe(200)

    const completed = await ctx.app.request(
      `${API}/objects/${draft.id}/uploads/${draft.upload.sessionId}/completions`,
      {
        method: 'POST',
        headers: bearer(tokens.access_token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ parts: [{ partNumber: 1, etag: 'abc' }] }),
      },
    )
    expect(completed.status, await completed.clone().text()).toBe(200)

    const fetched = await ctx.app.request(`${API}/objects/${draft.id}`, { headers: bearer(tokens.access_token) })
    expect(fetched.status, await fetched.clone().text()).toBe(200)
    await expect(fetched.json()).resolves.toMatchObject({ id: draft.id, status: 'active' })
  })

  it('refreshes a standard token, tolerates a concurrent reuse, and accepts the refreshed token [spec: oauth-server/standard-client-refresh]', async () => {
    const ctx = await createTestApp()
    const { client, tokens } = await connectStandardClient(ctx)
    expect(tokens.refresh_token).toBeTruthy()

    const first = await refresh(ctx, client, tokens.refresh_token!)
    const firstBody = (await first.json()) as TokenResponse
    expect(first.status, JSON.stringify(firstBody)).toBe(200)
    const reused = await refresh(ctx, client, tokens.refresh_token!)
    const reusedBody = (await reused.json()) as TokenResponse
    expect(reused.status, JSON.stringify(reusedBody)).toBe(200)
    expect(reusedBody.access_token).toBe(firstBody.access_token)

    expect(decodeJwt(firstBody.access_token).aud).toEqual(expect.arrayContaining([API]))
    const list = await ctx.app.request(`${API}/objects`, { headers: bearer(firstBody.access_token) })
    expect(list.status, await list.clone().text()).toBe(200)
  })

  it('answers two simultaneous refreshes of one token with the same rotated tokens [spec: oauth-server/standard-client-refresh]', async () => {
    const ctx = await createTestApp()
    const { client, tokens } = await connectStandardClient(ctx)

    const responses = await Promise.all([
      refresh(ctx, client, tokens.refresh_token!),
      refresh(ctx, client, tokens.refresh_token!),
    ])
    const bodies = (await Promise.all(responses.map((response) => response.json()))) as TokenResponse[]
    expect(
      responses.map((response) => response.status),
      JSON.stringify(bodies),
    ).toEqual([200, 200])
    expect(bodies[1].access_token).toBe(bodies[0].access_token)
    expect(bodies[1].refresh_token).toBe(bodies[0].refresh_token)
  })

  it('rejects the Bearer token once the user revokes the grant [spec: oauth-server/standard-client-revoked]', async () => {
    const ctx = await createTestApp()
    const { user, tokens } = await connectStandardClient(ctx)
    const before = await ctx.app.request(`${API}/objects`, { headers: bearer(tokens.access_token) })
    expect(before.status).toBe(200)

    const grants = await ctx.app.request(`${API}/oauth-grants`, { headers: { Cookie: user.cookie } })
    const { items } = (await grants.json()) as { items: Array<{ id: string }> }
    expect(items).toHaveLength(1)
    const revoked = await ctx.app.request(`${API}/oauth-grants/${items[0].id}`, {
      method: 'DELETE',
      headers: { Cookie: user.cookie, Origin: ORIGIN },
    })
    expect(revoked.status).toBe(204)

    const after = await ctx.app.request(`${API}/objects`, { headers: bearer(tokens.access_token) })
    expect(after.status).toBe(401)
    expect(after.headers.get('www-authenticate')).toMatch(/^Bearer /)
  })

  it('does not bring back a revoked token when the user consents to the same workspace again [spec: oauth-server/standard-client-revoked]', async () => {
    const ctx = await createTestApp()
    const { user, client, tokens } = await connectStandardClient(ctx)
    const grants = await ctx.app.request(`${API}/oauth-grants`, { headers: { Cookie: user.cookie } })
    const { items } = (await grants.json()) as { items: Array<{ id: string }> }
    await ctx.app.request(`${API}/oauth-grants/${items[0].id}`, {
      method: 'DELETE',
      headers: { Cookie: user.cookie, Origin: ORIGIN },
    })
    // Grant times have second precision; consent again in a later second than the old token was issued.
    await new Promise((resolve) => setTimeout(resolve, 1100))

    const scope = `openid offline_access ${API_SCOPES}`
    const { verifier, location } = await authorize(ctx, client, user.cookie, { scope })
    const consented = await consent(ctx, user.cookie, location, [user.workspaceId])
    const fresh = await exchangeCode(ctx, client, ((await consented.json()) as { url: string }).url, verifier)

    const old = await ctx.app.request(`${API}/objects`, { headers: bearer(tokens.access_token) })
    expect(old.status).toBe(401)
    const current = await ctx.app.request(`${API}/objects`, { headers: bearer(fresh.access_token) })
    expect(current.status, await current.clone().text()).toBe(200)
  })

  it('keeps one working connection per workspace for the same client [spec: oauth-server/standard-client-one-workspace]', async () => {
    const ctx = await createTestApp()
    await insertStorage(ctx)
    const { user, client, tokens: first } = await connectStandardClient(ctx)
    const team = await createTeamWorkspace(ctx, user.cookie, 'Second Connection')

    // The client cannot name a workspace, so a second authorization must show the picker again.
    const scope = `openid offline_access ${API_SCOPES}`
    const { verifier, location } = await authorize(ctx, client, user.cookie, { scope })
    const consented = await consent(ctx, user.cookie, location, [team])
    const consentBody = (await consented.json()) as { url: string }
    expect(consented.status, JSON.stringify(consentBody)).toBe(200)
    const second = await exchangeCode(ctx, client, consentBody.url, verifier)
    expect(second.authorization_details).toEqual([{ type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier: team }])

    for (const [token, workspaceId] of [
      [first.access_token, user.workspaceId],
      [second.access_token, team],
    ]) {
      const list = await ctx.app.request(`${API}/objects`, { headers: bearer(token) })
      expect(list.status, `${workspaceId}: ${await list.clone().text()}`).toBe(200)
    }
    const refreshed = await refresh(ctx, client, first.refresh_token!)
    const refreshedBody = (await refreshed.json()) as TokenResponse
    expect(refreshed.status, JSON.stringify(refreshedBody)).toBe(200)
    expect(refreshedBody.authorization_details).toEqual([
      { type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier: user.workspaceId },
    ])
  })

  it('revokes one workspace and keeps the other connection working [spec: oauth-server/revoke-one-workspace]', async () => {
    const ctx = await createTestApp()
    await insertStorage(ctx)
    const { user, client, tokens: first } = await connectStandardClient(ctx)
    const team = await createTeamWorkspace(ctx, user.cookie, 'Keep This Connection')
    const headers = { Cookie: user.cookie, Origin: ORIGIN }
    const scope = `openid offline_access ${API_SCOPES}`

    async function issueCode(workspaceId: string) {
      const { verifier, location } = await authorize(ctx, client, user.cookie, { scope })
      const consented = await consent(ctx, user.cookie, location, [workspaceId])
      expect(consented.status).toBe(200)
      const { url } = (await consented.json()) as { url: string }
      return [url, verifier] as const
    }

    async function grants() {
      const response = await ctx.app.request(`${API}/oauth-grants`, { headers })
      expect(response.status).toBe(200)
      return oauthGrantListSchema.parse(await response.json()).items
    }

    async function expectInvalidGrant(response: Response) {
      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toMatchObject({ error: 'invalid_grant' })
    }

    const second = await exchangeCode(ctx, client, ...(await issueCode(team)))
    const pendingFirst = await issueCode(user.workspaceId)
    const pendingSecond = await issueCode(team)
    const rotatedFirst = await refresh(ctx, client, first.refresh_token!)
    expect(rotatedFirst.status).toBe(200)
    const latestFirst = (await rotatedFirst.json()) as TokenResponse
    const [grant] = await grants()
    expect(grant.canRevokeWorkspaces).toBe(true)
    expect(grant.workspaces.map(({ id }) => id)).toEqual(expect.arrayContaining([user.workspaceId, team]))

    const grantUrl = `${API}/oauth-grants/${grant.id}`
    const workspaceUrl = `${grantUrl}/workspaces/${user.workspaceId}`
    const otherUser = await signUpUser(ctx, 'not-the-grant-owner@example.com')
    expect(
      (await ctx.app.request(workspaceUrl, { method: 'DELETE', headers: { ...headers, Cookie: otherUser.cookie } }))
        .status,
    ).toBe(404)
    expect((await ctx.app.request(workspaceUrl, { method: 'DELETE', headers })).status).toBe(204)
    expect(await grants()).toMatchObject([{ id: grant.id, workspaces: [{ id: team }] }])
    expect((await ctx.app.request(`${API}/objects`, { headers: bearer(first.access_token) })).status).toBe(401)
    await expectInvalidGrant(await refresh(ctx, client, first.refresh_token!))
    await expectInvalidGrant(await refresh(ctx, client, latestFirst.refresh_token!))

    expect((await ctx.app.request(`${API}/objects`, { headers: bearer(second.access_token) })).status).toBe(200)
    const refreshedSecond = await refresh(ctx, client, second.refresh_token!)
    expect(refreshedSecond.status).toBe(200)
    const latestSecond = (await refreshedSecond.json()) as TokenResponse
    expect((await ctx.app.request(`${API}/objects`, { headers: bearer(latestSecond.access_token) })).status).toBe(200)
    await exchangeCode(ctx, client, ...pendingSecond)

    const reconnected = await exchangeCode(ctx, client, ...(await issueCode(user.workspaceId)))
    expect(decodeJwt(reconnected.access_token).zpan_workspace_connection).not.toBe(
      decodeJwt(first.access_token).zpan_workspace_connection,
    )
    await expectInvalidGrant(await redeemCode(ctx, client, ...pendingFirst))
    expect((await ctx.app.request(`${API}/objects`, { headers: bearer(first.access_token) })).status).toBe(401)
    expect((await ctx.app.request(`${API}/objects`, { headers: bearer(reconnected.access_token) })).status).toBe(200)

    const pendingWholeApp = [await issueCode(team), await issueCode(user.workspaceId)]
    expect((await ctx.app.request(grantUrl, { method: 'DELETE', headers })).status).toBe(204)
    expect(await grants()).toEqual([])
    await expectInvalidGrant(await refresh(ctx, client, second.refresh_token!))
    for (const connection of [latestSecond, reconnected]) {
      expect((await ctx.app.request(`${API}/objects`, { headers: bearer(connection.access_token) })).status).toBe(401)
      await expectInvalidGrant(await refresh(ctx, client, connection.refresh_token!))
    }
    for (const code of pendingWholeApp) {
      await expectInvalidGrant(await redeemCode(ctx, client, ...code))
    }
  })

  describe('reuse of a spent refresh token', () => {
    async function connectTwoWorkspaces(ctx: TestCtx) {
      await insertStorage(ctx)
      const { user, client, tokens: first } = await connectStandardClient(ctx)
      const team = await createTeamWorkspace(ctx, user.cookie, 'Other Connection')
      const scope = `openid offline_access ${API_SCOPES}`
      const { verifier, location } = await authorize(ctx, client, user.cookie, { scope })
      const consented = await consent(ctx, user.cookie, location, [team])
      const second = await exchangeCode(ctx, client, ((await consented.json()) as { url: string }).url, verifier)
      return { client, first, second }
    }

    async function rotate(ctx: TestCtx, client: Client, refreshToken: string) {
      const response = await refresh(ctx, client, refreshToken)
      const body = (await response.json()) as TokenResponse
      expect(response.status, JSON.stringify(body)).toBe(200)
      return body
    }

    function passReuseWindow() {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11_000 })
    }

    async function expectRefreshRejected(ctx: TestCtx, client: Client, refreshToken: string) {
      const response = await refresh(ctx, client, refreshToken)
      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toMatchObject({ error: 'invalid_grant' })
    }

    async function expectConnectionWorks(ctx: TestCtx, client: Client, refreshToken: string) {
      const refreshed = await rotate(ctx, client, refreshToken)
      const list = await ctx.app.request(`${API}/objects`, { headers: bearer(refreshed.access_token) })
      expect(list.status, await list.clone().text()).toBe(200)
    }

    afterEach(() => {
      vi.useRealTimers()
    })

    it('revokes only the connection that refreshed with it [spec: oauth-server/refresh-reuse-revokes-one-connection]', async () => {
      const ctx = await createTestApp()
      const { client, first, second } = await connectTwoWorkspaces(ctx)
      const current = await rotate(ctx, client, first.refresh_token!)
      passReuseWindow()

      await expectRefreshRejected(ctx, client, first.refresh_token!)
      await expectRefreshRejected(ctx, client, current.refresh_token!)
      await expectConnectionWorks(ctx, client, second.refresh_token!)
    })

    it('revokes only the connection that presented it for revocation [spec: oauth-server/refresh-reuse-revokes-one-connection]', async () => {
      const ctx = await createTestApp()
      const { client, first, second } = await connectTwoWorkspaces(ctx)
      const current = await rotate(ctx, client, first.refresh_token!)
      passReuseWindow()

      const revoked = await ctx.app.request(`${ORIGIN}/api/auth/oauth2/revoke`, {
        method: 'POST',
        headers: { Authorization: client.basic, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: first.refresh_token!, token_type_hint: 'refresh_token' }).toString(),
      })
      expect(revoked.status).toBe(200)
      await expectRefreshRejected(ctx, client, current.refresh_token!)
      await expectConnectionWorks(ctx, client, second.refresh_token!)
    })

    it('still revokes a single connection that refreshed with it [spec: oauth-server/refresh-reuse-revokes-one-connection]', async () => {
      const ctx = await createTestApp()
      const { client, tokens } = await connectStandardClient(ctx)
      const current = await rotate(ctx, client, tokens.refresh_token!)
      passReuseWindow()

      await expectRefreshRejected(ctx, client, tokens.refresh_token!)
      await expectRefreshRejected(ctx, client, current.refresh_token!)
    })
  })

  it('never skips the consent page for an ordinary client, so scopes granted for one workspace stay there [spec: oauth-server/standard-client-one-workspace]', async () => {
    const ctx = await createTestApp()
    const readOnly = `openid offline_access ${AuthorizationScope.OBJECTS_READ}`
    const readDelete = `${readOnly} ${AuthorizationScope.OBJECTS_DELETE}`
    const user = await signUpUser(ctx, `widen-${crypto.randomUUID()}@example.com`)
    const team = await createTeamWorkspace(ctx, user.cookie, 'Delete Team')
    const client = await register(ctx, { scope: readDelete })
    for (const [scope, workspaceId] of [
      [readOnly, user.workspaceId],
      [readDelete, team],
    ]) {
      const { location } = await authorize(ctx, client, user.cookie, { scope })
      expect((await consent(ctx, user.cookie, location, [workspaceId])).status).toBe(200)
    }

    const named = { scope: readDelete, authorization_details: workspaceDetails(user.workspaceId) }
    const again = await authorize(ctx, client, user.cookie, named)
    expect(again.location).toMatch(/^\/oauth\/consent\?/)
    const withoutScope = await authorize(ctx, client, user.cookie, { resource: API })
    expect(withoutScope.location).toMatch(/^\/oauth\/consent\?/)
    const silent = await authorize(ctx, client, user.cookie, { ...named, prompt: 'none' })
    const callback = new URL(silent.location)
    expect(callback.searchParams.get('error')).toBe('consent_required')
    expect(callback.searchParams.get('code')).toBeNull()
  })

  it('limits an ordinary client to one workspace at consent [spec: oauth-server/standard-client-one-workspace]', async () => {
    const ctx = await createTestApp()
    const user = await signUpUser(ctx, 'one-workspace@example.com')
    const team = await createTeamWorkspace(ctx, user.cookie, 'Second Team')
    const scope = `openid offline_access ${API_SCOPES}`
    const client = await register(ctx, { scope })
    const { location } = await authorize(ctx, client, user.cookie, { scope })

    const context = await ctx.app.request(
      `${API}/oauth-consent?oauthQuery=${encodeURIComponent(location.slice(location.indexOf('?') + 1))}`,
      { headers: { Cookie: user.cookie } },
    )
    await expect(context.json()).resolves.toMatchObject({ workspaceSelection: 'single' })

    const tooMany = await consent(ctx, user.cookie, location, [user.workspaceId, team])
    expect(tooMany.status).toBe(400)

    const direct = await ctx.app.request(`${ORIGIN}/api/auth/oauth2/consent`, {
      method: 'POST',
      headers: { Cookie: user.cookie, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accept: true,
        oauth_query: location.slice(location.indexOf('?') + 1),
        authorization_details: [user.workspaceId, team].map((identifier) => ({
          type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE,
          identifier,
        })),
      }),
    })
    expect(direct.status).toBe(400)
    await expect(direct.json()).resolves.toMatchObject({ error: 'invalid_authorization_details' })
  })

  it('lets a token-exchange client still select several workspaces [spec: oauth-server/broker-multi-workspace]', async () => {
    const ctx = await createTestApp()
    const user = await signUpUser(ctx, 'broker-workspaces@example.com')
    const team = await createTeamWorkspace(ctx, user.cookie, 'Broker Team')
    const client = await register(ctx, {
      grant_types: [
        'authorization_code',
        'refresh_token',
        'urn:ietf:params:oauth:grant-type:jwt-bearer',
        'urn:ietf:params:oauth:grant-type:token-exchange',
      ],
      jwks_uri: 'https://client.example.com/jwks',
    })
    const { location } = await authorize(ctx, client, user.cookie, {
      scope: `openid offline_access ${API_SCOPES}`,
      resource: API,
      authorization_details: JSON.stringify([{ type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE }]),
    })
    const context = await ctx.app.request(
      `${API}/oauth-consent?oauthQuery=${encodeURIComponent(location.slice(location.indexOf('?') + 1))}`,
      { headers: { Cookie: user.cookie } },
    )
    await expect(context.json()).resolves.toMatchObject({ workspaceSelection: 'multiple' })
    const consented = await consent(ctx, user.cookie, location, [user.workspaceId, team])
    const body = (await consented.json()) as { url: string }
    expect(consented.status, JSON.stringify(body)).toBe(200)
    expect(body.url).toContain('code=')
    const headers = { Cookie: user.cookie, Origin: ORIGIN }
    const listed = await ctx.app.request(`${API}/oauth-grants`, { headers })
    const [grant] = oauthGrantListSchema.parse(await listed.json()).items
    expect(grant.canRevokeWorkspaces).toBeUndefined()
    const partial = await ctx.app.request(`${API}/oauth-grants/${grant.id}/workspaces/${team}`, {
      method: 'DELETE',
      headers,
    })
    expect(partial.status).toBe(404)
    const after = await ctx.app.request(`${API}/oauth-grants`, { headers })
    expect(oauthGrantListSchema.parse(await after.json()).items[0].workspaces).toHaveLength(2)
  })

  it('refuses a broker token without an actor at the API [spec: oauth-server/broker-multi-workspace]', async () => {
    const ctx = await createTestApp()
    serveJwks(ctx)
    const user = await signUpUser(ctx, 'broker-subject@example.com')
    const client = await register(ctx, {
      grant_types: [
        'authorization_code',
        'refresh_token',
        'urn:ietf:params:oauth:grant-type:jwt-bearer',
        'urn:ietf:params:oauth:grant-type:token-exchange',
      ],
      jwks_uri: 'https://client.example.com/jwks',
    })
    const { verifier, location } = await authorize(ctx, client, user.cookie, {
      scope: `openid offline_access ${API_SCOPES}`,
      resource: API,
      authorization_details: JSON.stringify([{ type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE }]),
    })
    const consented = await consent(ctx, user.cookie, location, [user.workspaceId])
    const subject = await exchangeCode(ctx, client, ((await consented.json()) as { url: string }).url, verifier)
    expect(decodeJwt(subject.access_token).act).toBeUndefined()

    const response = await ctx.app.request(`${API}/objects`, { headers: bearer(subject.access_token) })
    expect(response.status).toBe(401)
  })

  it('refuses RFC 7592 updates that change grant_types so a broker cannot drop token exchange to call /api without an actor [spec: oauth-server/immutable-client-grant-types]', async () => {
    const ctx = await createTestApp()
    serveJwks(ctx)
    const user = await signUpUser(ctx, 'broker-downgrade@example.com')
    const team = await createTeamWorkspace(ctx, user.cookie, 'Broker Downgrade Team')
    const brokerGrants = [
      'authorization_code',
      'refresh_token',
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
      'urn:ietf:params:oauth:grant-type:token-exchange',
    ]
    const client = await register(ctx, {
      client_name: 'Broker Client',
      scope: `openid offline_access ${API_SCOPES}`,
      grant_types: brokerGrants,
      jwks_uri: 'https://client.example.com/jwks',
    })
    const { verifier, location } = await authorize(ctx, client, user.cookie, {
      scope: `openid offline_access ${API_SCOPES}`,
      resource: API,
      authorization_details: JSON.stringify([{ type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE }]),
    })
    const consented = await consent(ctx, user.cookie, location, [user.workspaceId, team])
    expect(consented.status).toBe(200)
    const subject = await exchangeCode(ctx, client, ((await consented.json()) as { url: string }).url, verifier)
    expect(decodeJwt(subject.access_token).act).toBeUndefined()
    expect((await ctx.app.request(`${API}/objects`, { headers: bearer(subject.access_token) })).status).toBe(401)

    const managementAuth = {
      Authorization: `Bearer ${client.registration_access_token}`,
      'Content-Type': 'application/json',
    }
    const baseUpdate = {
      client_id: client.client_id,
      client_secret: client.client_secret,
      client_name: 'Broker Client',
      redirect_uris: [REDIRECT_URI],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
      scope: `openid offline_access ${API_SCOPES}`,
      jwks_uri: 'https://client.example.com/jwks',
    }

    // Attempt to drop token-exchange and jwt-bearer to become an ordinary client.
    const dropGrant = await ctx.app.request(client.registration_client_uri, {
      method: 'PUT',
      headers: managementAuth,
      body: JSON.stringify({
        ...baseUpdate,
        grant_types: ['authorization_code', 'refresh_token'],
      }),
    })
    expect(dropGrant.status).toBe(400)
    await expect(dropGrant.json()).resolves.toMatchObject({ error: 'invalid_client_metadata' })

    // Omitting grant_types defaults to ['authorization_code'], which also changes a broker's grant_types.
    const omitGrant = await ctx.app.request(client.registration_client_uri, {
      method: 'PUT',
      headers: managementAuth,
      body: JSON.stringify(baseUpdate),
    })
    expect(omitGrant.status).toBe(400)
    await expect(omitGrant.json()).resolves.toMatchObject({ error: 'invalid_client_metadata' })

    // Re-authorizing with an explicit workspace from the existing consent must still produce a broker token refused at /api without act.
    const reauth = await authorize(ctx, client, user.cookie, {
      scope: `openid offline_access ${API_SCOPES}`,
      resource: API,
      authorization_details: workspaceDetails(user.workspaceId),
    })
    const callbackUrl = reauth.location.startsWith('/oauth/consent?')
      ? ((await (await consent(ctx, user.cookie, reauth.location, [user.workspaceId])).json()) as { url: string }).url
      : reauth.location
    const reissued = await exchangeCode(ctx, client, callbackUrl, reauth.verifier)
    expect(decodeJwt(reissued.access_token).act).toBeUndefined()
    expect((await ctx.app.request(`${API}/objects`, { headers: bearer(reissued.access_token) })).status).toBe(401)

    // Keeping the same grant_types set (even in a different order) still allows updating other metadata.
    const keepGrants = await ctx.app.request(client.registration_client_uri, {
      method: 'PUT',
      headers: managementAuth,
      body: JSON.stringify({
        ...baseUpdate,
        client_name: 'Broker Client Renamed',
        grant_types: [...brokerGrants].reverse(),
      }),
    })
    expect(keepGrants.status, await keepGrants.clone().text()).toBe(200)
    await expect(keepGrants.json()).resolves.toMatchObject({
      client_name: 'Broker Client Renamed',
      grant_types: expect.arrayContaining(brokerGrants),
    })
  })

  it('refuses RFC 7592 updates that add or remove grant_types on an ordinary client, while allowing omitted defaults', async () => {
    const ctx = await createTestApp()
    const client = await register(ctx, {
      client_name: 'Ordinary App',
      scope: `openid offline_access ${API_SCOPES}`,
    })
    const authHeaders = {
      Authorization: `Bearer ${client.registration_access_token}`,
      'Content-Type': 'application/json',
    }
    const base = {
      client_id: client.client_id,
      client_secret: client.client_secret,
      client_name: 'Ordinary App',
      redirect_uris: [REDIRECT_URI],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
      scope: `openid offline_access ${API_SCOPES}`,
    }

    const escalate = await ctx.app.request(client.registration_client_uri, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        ...base,
        grant_types: [
          'authorization_code',
          'refresh_token',
          'urn:ietf:params:oauth:grant-type:jwt-bearer',
          'urn:ietf:params:oauth:grant-type:token-exchange',
        ],
      }),
    })
    expect(escalate.status).toBe(400)
    await expect(escalate.json()).resolves.toMatchObject({ error: 'invalid_client_metadata' })

    const dropRefresh = await ctx.app.request(client.registration_client_uri, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ ...base, grant_types: ['authorization_code'] }),
    })
    expect(dropRefresh.status).toBe(400)
    await expect(dropRefresh.json()).resolves.toMatchObject({ error: 'invalid_client_metadata' })

    const codeOnly = await register(ctx, {
      client_name: 'Code Only App',
      grant_types: ['authorization_code'],
      scope: `openid ${API_SCOPES}`,
    })
    const omittedDefault = await ctx.app.request(codeOnly.registration_client_uri, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${codeOnly.registration_access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_id: codeOnly.client_id,
        client_secret: codeOnly.client_secret,
        client_name: 'Code Only App v2',
        redirect_uris: [REDIRECT_URI],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_basic',
        scope: `openid ${API_SCOPES}`,
      }),
    })
    expect(omittedDefault.status, await omittedDefault.clone().text()).toBe(200)
    await expect(omittedDefault.json()).resolves.toMatchObject({
      client_name: 'Code Only App v2',
      grant_types: ['authorization_code'],
    })
  })

  it('keeps an opaque token without API access for a sign-in-only client [spec: oauth-server/sign-in-only-client]', async () => {
    const ctx = await createTestApp()
    const user = await signUpUser(ctx, 'sign-in-only@example.com')
    const scope = 'openid profile email offline_access'
    const client = await register(ctx, { scope })
    const { verifier, location } = await authorize(ctx, client, user.cookie, { scope })
    const context = await ctx.app.request(
      `${API}/oauth-consent?oauthQuery=${encodeURIComponent(location.slice(location.indexOf('?') + 1))}`,
      { headers: { Cookie: user.cookie } },
    )
    await expect(context.json()).resolves.toMatchObject({ workspaceSelection: 'none', workspaces: [], scopes: [] })
    const consented = await consent(ctx, user.cookie, location, [])
    const consentBody = (await consented.json()) as { url: string }
    expect(consented.status, JSON.stringify(consentBody)).toBe(200)
    const tokens = await exchangeCode(ctx, client, consentBody.url, verifier)

    expect(tokens.access_token.split('.')).toHaveLength(1)
    const list = await ctx.app.request(`${API}/objects`, { headers: bearer(tokens.access_token) })
    expect(list.status).toBe(401)
  })

  it('lists and revokes sign-in-only access for its owner [spec: oauth-server/revoke-sign-in-only-grant]', async () => {
    const ctx = await createTestApp()
    const { user, client: workspaceClient, tokens: workspaceTokens } = await connectStandardClient(ctx)
    const otherUser = await signUpUser(ctx, 'other-sign-in-grant@example.com')
    const scope = 'openid profile email offline_access'
    const client = await register(ctx, { scope })
    const signIn = async (cookie: string) => {
      const { verifier, location } = await authorize(ctx, client, cookie, { scope })
      const approval = await consent(ctx, cookie, location, [])
      expect(approval.status).toBe(200)
      return exchangeCode(ctx, client, ((await approval.json()) as { url: string }).url, verifier)
    }
    const tokens = await signIn(user.cookie)
    const otherTokens = await signIn(otherUser.cookie)
    const listGrants = async (cookie: string) => {
      const response = await ctx.app.request(`${API}/oauth-grants`, { headers: { Cookie: cookie } })
      expect(response.status).toBe(200)
      return oauthGrantListSchema.parse(await response.json()).items
    }
    const userinfo = (token: string) => ctx.app.request(`${API}/auth/oauth2/userinfo`, { headers: bearer(token) })

    const grants = await listGrants(user.cookie)
    const grant = grants.find((item) => item.clientId === client.client_id)
    const workspaceGrant = grants.find((item) => item.clientId === workspaceClient.client_id)
    expect(grant).toMatchObject({ userId: user.userId, workspaces: [], scopes: [] })
    expect(workspaceGrant).toMatchObject({ workspaces: [{ id: user.workspaceId }], scopes: API_SCOPES.split(' ') })
    const otherGrants = await listGrants(otherUser.cookie)
    expect(otherGrants).toEqual([expect.objectContaining({ clientId: client.client_id, userId: otherUser.userId })])
    expect(otherGrants[0].id).not.toBe(grant!.id)

    const revoke = (cookie: string) =>
      ctx.app.request(`${API}/oauth-grants/${grant!.id}`, {
        method: 'DELETE',
        headers: { Cookie: cookie, Origin: ORIGIN },
      })
    expect((await revoke(otherUser.cookie)).status).toBe(404)
    expect((await userinfo(tokens.access_token)).status).toBe(200)
    expect((await revoke(user.cookie)).status).toBe(204)

    expect(await listGrants(user.cookie)).toEqual([workspaceGrant])
    expect(await listGrants(otherUser.cookie)).toEqual(otherGrants)
    expect((await userinfo(tokens.access_token)).status).toBe(401)
    expect(tokens.refresh_token).toBeTruthy()
    const revokedRefresh = await refresh(ctx, client, tokens.refresh_token!)
    expect(revokedRefresh.status).toBe(400)
    await expect(revokedRefresh.json()).resolves.toMatchObject({ error: 'invalid_grant' })
    expect((await userinfo(otherTokens.access_token)).status).toBe(200)
    expect((await refresh(ctx, client, otherTokens.refresh_token!)).status).toBe(200)
    expect((await ctx.app.request(`${API}/objects`, { headers: bearer(workspaceTokens.access_token) })).status).toBe(
      200,
    )
    expect((await refresh(ctx, workspaceClient, workspaceTokens.refresh_token!)).status).toBe(200)
  })

  it('still requires DPoP from a client registered with DPoP-bound tokens [spec: oauth-server/dpop-bound-client]', async () => {
    const ctx = await createTestApp()
    const user = await signUpUser(ctx, 'dpop-client@example.com')
    const scope = `openid offline_access ${API_SCOPES}`
    serveJwks(ctx)
    const client = await register(ctx, { scope, dpop_bound_access_tokens: true })
    const { verifier, location } = await authorize(ctx, client, user.cookie, { scope })
    const consented = await consent(ctx, user.cookie, location, [user.workspaceId])
    const consentBody = (await consented.json()) as { url: string }
    expect(consented.status, JSON.stringify(consentBody)).toBe(200)
    const code = new URL(consentBody.url).searchParams.get('code')!

    const withoutProof = await ctx.app.request(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { Authorization: client.basic, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
      }).toString(),
    })
    expect(withoutProof.status).toBe(400)

    const second = await authorize(ctx, client, user.cookie, { scope })
    const secondConsent = (await (await consent(ctx, user.cookie, second.location, [user.workspaceId])).json()) as {
      url: string
    }
    const secondCode = new URL(secondConsent.url).searchParams.get('code')!
    const { privateKey, publicKey } = await generateKeyPair('ES256')
    const jwk = await exportJWK(publicKey)
    const proof = await new SignJWT({ htm: 'POST', htu: TOKEN_ENDPOINT })
      .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk })
      .setIssuedAt()
      .setJti(crypto.randomUUID())
      .sign(privateKey)
    const bound = await ctx.app.request(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { Authorization: client.basic, DPoP: proof, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: secondCode,
        redirect_uri: REDIRECT_URI,
        code_verifier: second.verifier,
      }).toString(),
    })
    const tokens = (await bound.json()) as TokenResponse
    expect(bound.status, JSON.stringify(tokens)).toBe(200)
    expect(tokens.token_type).toBe('DPoP')

    const asBearer = await ctx.app.request(`${API}/objects`, { headers: bearer(tokens.access_token) })
    expect(asBearer.status).toBe(401)

    const apiProof = await new SignJWT({
      htm: 'GET',
      htu: `${API}/objects`,
      ath: await deriveDpopAth(tokens.access_token),
    })
      .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk })
      .setIssuedAt()
      .setJti(crypto.randomUUID())
      .sign(privateKey)
    const withProof = await ctx.app.request(`${API}/objects`, {
      headers: { Authorization: `DPoP ${tokens.access_token}`, DPoP: apiProof },
    })
    expect(withProof.status, await withProof.clone().text()).toBe(200)
  })

  it('rejects a tampered OAuth Bearer token with a Bearer challenge', async () => {
    const ctx = await createTestApp()
    const { tokens } = await connectStandardClient(ctx)
    const tampered = `${tokens.access_token.slice(0, -4)}AAAA`
    const rejected = await ctx.app.request(`${API}/objects`, { headers: bearer(tampered) })
    expect(rejected.status).toBe(401)
    expect(rejected.headers.get('www-authenticate')).toMatch(/^Bearer /)
  })

  it('grants a standard registration the scopes it asked for, or the sign-in defaults', async () => {
    const ctx = await createTestApp()
    const requested = await register(ctx, { scope: `openid offline_access ${API_SCOPES}` })
    expect(requested.scope).toBe(`openid offline_access ${API_SCOPES}`)
    const defaulted = await register(ctx, {})
    expect(defaulted.scope).toBe('openid profile email offline_access')

    const user = await signUpUser(ctx, 'scope-limits@example.com')
    const { location } = await authorize(ctx, defaulted, user.cookie, { scope: `openid ${API_SCOPES}` })
    expect(new URL(location, ORIGIN).searchParams.get('error')).toBe('invalid_scope')
  })

  it('publishes Bearer support without a global DPoP requirement in the protected resource metadata', async () => {
    const ctx = await createTestApp()
    const response = await ctx.app.request(`${ORIGIN}/.well-known/oauth-protected-resource/api`)
    const metadata = (await response.json()) as Record<string, unknown>
    expect(metadata).toMatchObject({ resource: API, bearer_methods_supported: ['header'] })
    expect(metadata.dpop_bound_access_tokens_required).toBeUndefined()
  })
})
