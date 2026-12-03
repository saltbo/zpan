import { WORKSPACE_AUTHORIZATION_DETAIL_TYPE } from '@shared/oauth'
import { describe, expect, it } from 'vitest'
import { withApiAuthorizationDefaults, withWorkspacePicker } from './oauth-request-defaults'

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

  it('leaves sign-in-only requests and explicit parameters alone', () => {
    expect(withApiAuthorizationDefaults({ scope: 'openid profile' }, AUDIENCE)).toEqual({ scope: 'openid profile' })
    const explicit = { scope: 'objects:read', resource: 'https://other.example', authorization_details: identified }
    expect(withApiAuthorizationDefaults(explicit, AUDIENCE)).toEqual(explicit)
  })
})

describe('withWorkspacePicker', () => {
  it('asks an ordinary client user to pick a workspace for every unidentified request', () => {
    expect(withWorkspacePicker({ authorization_details: unidentified }, ORDINARY)).toEqual({
      authorization_details: unidentified,
      prompt: 'consent',
    })
    expect(withWorkspacePicker({ authorization_details: unidentified, prompt: 'login' }, ORDINARY)).toMatchObject({
      prompt: 'login consent',
    })
  })

  it('leaves brokers, named workspaces, unknown clients and prompt=none alone', () => {
    expect(withWorkspacePicker({ authorization_details: unidentified }, BROKER)).not.toHaveProperty('prompt')
    expect(withWorkspacePicker({ authorization_details: identified }, ORDINARY)).not.toHaveProperty('prompt')
    expect(withWorkspacePicker({ authorization_details: unidentified }, undefined)).not.toHaveProperty('prompt')
    expect(withWorkspacePicker({ authorization_details: 'not-json' }, ORDINARY)).not.toHaveProperty('prompt')
    expect(withWorkspacePicker({ authorization_details: unidentified, prompt: 'none' }, ORDINARY)).toMatchObject({
      prompt: 'none',
    })
  })
})
