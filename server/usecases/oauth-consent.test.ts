import { AuthorizationScope } from '@shared/authorization'
import { TOKEN_EXCHANGE_GRANT_TYPE, WORKSPACE_AUTHORIZATION_DETAIL_TYPE } from '@shared/oauth'
import { describe, expect, it, vi } from 'vitest'
import { getOAuthConsentContext } from './oauth-consent'
import type { OAuthGateway, OrgRepo } from './ports'

const db = {} as never
const CLIENT_ID = 'dynamic-client'
const CLIENT_NAME = 'FlareAuth'
const BROKER_GRANT_TYPES = ['authorization_code', 'refresh_token', TOKEN_EXCHANGE_GRANT_TYPE]

function org(overrides: Partial<OrgRepo> = {}): OrgRepo {
  return {
    listUserOrgs: vi.fn(async () => [{ id: 'org-1', name: 'Personal' }]),
    listUserWorkspaceCatalog: vi.fn(async () => []),
    findPersonalOrg: vi.fn(),
    getMemberRole: vi.fn(),
    getOrgNames: vi.fn(async () => new Map([['org-1', 'Personal']])),
    canReadOrg: vi.fn(async () => true),
    canWriteToOrg: vi.fn(),
    isPersonalOrg: vi.fn(),
    ...overrides,
  }
}

function deps(
  orgRepo: OrgRepo,
  client: {
    clientId?: string
    clientName?: string
    redirectUris?: string[]
    scopes?: string[]
    grantTypes?: string[]
  } = {},
) {
  return {
    org: orgRepo,
    oauth: {
      findClient: vi.fn(async () => ({
        clientId: client.clientId ?? CLIENT_ID,
        clientName: client.clientName ?? CLIENT_NAME,
        disabled: false,
        redirectUris: client.redirectUris ?? ['http://127.0.0.1:8484/callback'],
        responseTypes: ['code'],
        scopes: client.scopes ?? [
          'openid',
          'offline_access',
          AuthorizationScope.OBJECTS_READ,
          AuthorizationScope.QUOTA_READ,
        ],
        grantTypes: client.grantTypes ?? ['authorization_code', 'refresh_token'],
      })),
    } as unknown as OAuthGateway,
  }
}

function oauthQuery(overrides: Record<string, string> = {}) {
  return new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: 'http://127.0.0.1:8484/callback',
    response_type: 'code',
    scope: `openid offline_access ${AuthorizationScope.OBJECTS_READ} ${AuthorizationScope.QUOTA_READ}`,
    authorization_details: JSON.stringify([{ type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE }]),
    ...overrides,
  }).toString()
}

describe('OAuth consent usecase', () => {
  it('resolves a dynamically registered client instead of hard-coding its identity', async () => {
    const dynamicQuery = oauthQuery({
      client_id: 'dynamic-client',
      redirect_uri: 'https://broker.example.com/oauth/callback',
    })
    await expect(
      getOAuthConsentContext(
        deps(org(), {
          clientId: 'dynamic-client',
          clientName: 'Broker',
          redirectUris: ['https://broker.example.com/oauth/callback'],
        }),
        {
          db,
          userId: 'user-1',
          oauthQuery: dynamicQuery,
        },
      ),
    ).resolves.toMatchObject({
      clientId: 'dynamic-client',
      clientName: 'Broker',
      redirectUri: 'https://broker.example.com/oauth/callback',
    })
  })

  it('builds server-owned consent context for the active workspace', async () => {
    await expect(
      getOAuthConsentContext(deps(org()), {
        db,
        userId: 'user-1',
        oauthQuery: oauthQuery(),
      }),
    ).resolves.toEqual({
      clientId: CLIENT_ID,
      clientName: CLIENT_NAME,
      clientOrigin: 'http://127.0.0.1:8484',
      workspaceSelection: 'single',
      workspaces: [{ id: 'org-1', name: 'Personal' }],
      requestedWorkspaceIds: [],
      scopes: [AuthorizationScope.OBJECTS_READ, AuthorizationScope.QUOTA_READ],
      standardScopes: ['openid', 'offline_access'],
      redirectUri: 'http://127.0.0.1:8484/callback',
      grantLifetime: {
        accessTokenSeconds: 900,
        refreshTokenSeconds: 2_592_000,
      },
    })
  })

  it('accepts account-level workspace discovery as a consented scope', async () => {
    const scope = `${AuthorizationScope.WORKSPACES_DISCOVER} ${AuthorizationScope.OBJECTS_READ}`
    await expect(
      getOAuthConsentContext(deps(org(), { scopes: scope.split(' ') }), {
        db,
        userId: 'user-1',
        oauthQuery: oauthQuery({ scope }),
      }),
    ).resolves.toMatchObject({
      scopes: [AuthorizationScope.WORKSPACES_DISCOVER, AuthorizationScope.OBJECTS_READ],
    })
  })

  it('honors a workspace identifier fixed by the client', async () => {
    await expect(
      getOAuthConsentContext(deps(org()), {
        db,
        userId: 'user-1',
        oauthQuery: oauthQuery({
          authorization_details: JSON.stringify([{ type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier: 'org-1' }]),
        }),
      }),
    ).resolves.toMatchObject({
      workspaces: [{ id: 'org-1', name: 'Personal' }],
      requestedWorkspaceIds: ['org-1'],
    })
  })

  it('honors multiple workspace identifiers fixed by the client', async () => {
    const orgRepo = org({
      listUserOrgs: vi.fn(async () => [
        { id: 'org-1', name: 'Personal' },
        { id: 'org-2', name: 'Team' },
      ]),
    })

    await expect(
      getOAuthConsentContext(deps(orgRepo, { grantTypes: BROKER_GRANT_TYPES }), {
        db,
        userId: 'user-1',
        oauthQuery: oauthQuery({
          authorization_details: JSON.stringify([
            { type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier: 'org-1' },
            { type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier: 'org-2' },
          ]),
        }),
      }),
    ).resolves.toMatchObject({
      workspaceSelection: 'multiple',
      workspaces: [
        { id: 'org-1', name: 'Personal' },
        { id: 'org-2', name: 'Team' },
      ],
      requestedWorkspaceIds: ['org-1', 'org-2'],
    })
  })

  it('rejects several workspaces for a client without the token-exchange grant [spec: oauth-server/standard-client-one-workspace]', async () => {
    await expect(
      getOAuthConsentContext(deps(org()), {
        db,
        userId: 'user-1',
        oauthQuery: oauthQuery({
          authorization_details: JSON.stringify([
            { type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier: 'org-1' },
            { type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier: 'org-2' },
          ]),
        }),
      }),
    ).rejects.toMatchObject({ httpStatus: 400, message: 'This application can access exactly one workspace' })
  })

  it('asks for no workspace when the request only signs the user in [spec: oauth-server/sign-in-only-client]', async () => {
    await expect(
      getOAuthConsentContext(deps(org(), { scopes: ['openid', 'profile', 'email'] }), {
        db,
        userId: 'user-1',
        oauthQuery: new URLSearchParams({
          client_id: CLIENT_ID,
          redirect_uri: 'http://127.0.0.1:8484/callback',
          response_type: 'code',
          scope: 'openid profile email',
        }).toString(),
      }),
    ).resolves.toMatchObject({ workspaceSelection: 'none', workspaces: [], scopes: [] })
  })

  it('rejects a fixed workspace set the user cannot fully access', async () => {
    await expect(
      getOAuthConsentContext(deps(org(), { grantTypes: BROKER_GRANT_TYPES }), {
        db,
        userId: 'user-1',
        oauthQuery: oauthQuery({
          authorization_details: JSON.stringify([
            { type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier: 'org-1' },
            { type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier: 'org-2' },
          ]),
        }),
      }),
    ).rejects.toMatchObject({ httpStatus: 403 })
  })

  it('rejects requests that are not the managed authorization-code client flow', async () => {
    await expect(
      getOAuthConsentContext(deps(org()), {
        db,
        userId: 'user-1',
        oauthQuery: oauthQuery({ response_type: 'token' }),
      }),
    ).rejects.toMatchObject({ httpStatus: 400 })
  })

  it('rejects untrusted redirect URIs and non-grantable scopes', async () => {
    await expect(
      getOAuthConsentContext(deps(org()), {
        db,
        userId: 'user-1',
        oauthQuery: oauthQuery({ redirect_uri: 'https://evil.example/callback' }),
      }),
    ).rejects.toMatchObject({ httpStatus: 400 })

    await expect(
      getOAuthConsentContext(deps(org()), {
        db,
        userId: 'user-1',
        oauthQuery: oauthQuery({ scope: 'objects:unknown' }),
      }),
    ).rejects.toMatchObject({ httpStatus: 400 })
  })

  it('rejects users without available workspaces', async () => {
    await expect(
      getOAuthConsentContext(deps(org({ listUserOrgs: vi.fn(async () => []) })), {
        db,
        userId: 'user-1',
        oauthQuery: oauthQuery(),
      }),
    ).rejects.toMatchObject({ httpStatus: 403 })
  })

  it('rejects malformed authorization details', async () => {
    await expect(
      getOAuthConsentContext(deps(org()), {
        db,
        userId: 'user-1',
        oauthQuery: oauthQuery({ authorization_details: 'not-json' }),
      }),
    ).rejects.toMatchObject({ httpStatus: 400, message: 'Invalid OAuth authorization details' })
  })
})
