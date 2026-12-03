import { WORKSPACE_AUTHORIZATION_DETAIL_TYPE } from '@shared/oauth'
import { describe, expect, it } from 'vitest'
import { withApiAuthorizationDefaults, withWorkspaceConsent } from './oauth-request-defaults'

const AUDIENCE = 'https://files.example/api'
const ORDINARY = ['authorization_code', 'refresh_token']
const BROKER = [...ORDINARY, 'urn:ietf:params:oauth:grant-type:token-exchange']
const unidentified = JSON.stringify([{ type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE }])
const identified = JSON.stringify([{ type: WORKSPACE_AUTHORIZATION_DETAIL_TYPE, identifier: 'workspace-1' }])

describe('withApiAuthorizationDefaults', () => {
  it('defaults the API resource and one workspace entry for an API scope request', () => {
    expect(withApiAuthorizationDefaults({ scope: 'openid objects:read' }, AUDIENCE)).toEqual({
      scope: 'openid objects:read',
      resource: AUDIENCE,
      authorization_details: unidentified,
    })
  })

  it('treats an empty authorization_details list as absent', () => {
    expect(
      withApiAuthorizationDefaults({ scope: 'objects:read', authorization_details: '[]' }, AUDIENCE),
    ).toMatchObject({
      authorization_details: unidentified,
    })
  })

  it('leaves sign-in-only requests and explicit parameters alone', () => {
    expect(withApiAuthorizationDefaults({ scope: 'openid profile' }, AUDIENCE)).toEqual({ scope: 'openid profile' })
    const explicit = { scope: 'objects:read', resource: 'https://other.example', authorization_details: identified }
    expect(withApiAuthorizationDefaults(explicit, AUDIENCE)).toEqual(explicit)
  })
})

describe('withWorkspaceConsent', () => {
  it('makes an ordinary client show the consent page for every workspace request', () => {
    expect(withWorkspaceConsent({ authorization_details: unidentified }, ORDINARY)).toEqual({
      params: { authorization_details: unidentified, prompt: 'consent' },
      consentRequired: false,
    })
    expect(withWorkspaceConsent({ authorization_details: identified, prompt: 'login' }, ORDINARY)).toEqual({
      params: { authorization_details: identified, prompt: 'login consent' },
      consentRequired: false,
    })
  })

  it('answers prompt=none from an ordinary client with consent_required', () => {
    expect(withWorkspaceConsent({ authorization_details: identified, prompt: 'none' }, ORDINARY)).toMatchObject({
      consentRequired: true,
    })
  })

  it('leaves brokers, sign-in-only requests and unknown clients alone', () => {
    for (const [params, grantTypes] of [
      [{ authorization_details: unidentified }, BROKER],
      [{ scope: 'openid' }, ORDINARY],
      [{ authorization_details: 'not-json' }, ORDINARY],
      [{ authorization_details: unidentified }, undefined],
    ] as const) {
      expect(withWorkspaceConsent(params, grantTypes)).toEqual({ params, consentRequired: false })
    }
  })
})
