import { describe, expect, it, vi } from 'vitest'
import { handleTokenRequestWithRefreshReplay } from './oauth-refresh-replay'

const TOKEN_URL = 'https://files.example/api/auth/oauth2/token'
const invalidGrant = () => Response.json({ error: 'invalid_grant' }, { status: 400 })
const tokens = () => Response.json({ access_token: 'rotated' })
const noWait = async () => {}

function tokenRequest(body: Record<string, string>, headers: Record<string, string> = {}) {
  return new Request(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body).toString(),
  })
}

describe('handleTokenRequestWithRefreshReplay', () => {
  it('retries a refresh that lost the rotation race until the replay is available', async () => {
    const handle = vi
      .fn<(request: Request) => Promise<Response>>()
      .mockResolvedValueOnce(invalidGrant())
      .mockResolvedValueOnce(invalidGrant())
      .mockResolvedValueOnce(tokens())

    const response = await handleTokenRequestWithRefreshReplay(
      tokenRequest({ grant_type: 'refresh_token', refresh_token: 'r1' }),
      handle,
      noWait,
    )

    expect(response.status).toBe(200)
    expect(handle).toHaveBeenCalledTimes(3)
    await expect(handle.mock.calls[2][0].text()).resolves.toBe('grant_type=refresh_token&refresh_token=r1')
  })

  it('gives up on a refresh token that stays invalid', async () => {
    const handle = vi.fn(async () => invalidGrant())

    const response = await handleTokenRequestWithRefreshReplay(
      tokenRequest({ grant_type: 'refresh_token', refresh_token: 'stale' }),
      handle,
      noWait,
    )

    expect(response.status).toBe(400)
    expect(handle).toHaveBeenCalledTimes(5)
  })

  it('does not retry other grants, other errors, or requests with a single-use DPoP proof or client assertion', async () => {
    const handle = vi.fn(async () => invalidGrant())
    await handleTokenRequestWithRefreshReplay(tokenRequest({ grant_type: 'authorization_code' }), handle, noWait)
    await handleTokenRequestWithRefreshReplay(
      tokenRequest({ grant_type: 'refresh_token', refresh_token: 'r1' }, { DPoP: 'proof' }),
      handle,
      noWait,
    )
    const invalidClient = vi.fn(async () => Response.json({ error: 'invalid_client' }, { status: 401 }))
    await handleTokenRequestWithRefreshReplay(
      tokenRequest({ grant_type: 'refresh_token', refresh_token: 'r1' }),
      invalidClient,
      noWait,
    )

    await handleTokenRequestWithRefreshReplay(
      tokenRequest({ grant_type: 'refresh_token', refresh_token: 'r1', client_assertion: 'jwt' }),
      handle,
      noWait,
    )

    expect(handle).toHaveBeenCalledTimes(3)
    expect(invalidClient).toHaveBeenCalledTimes(1)
  })
})
