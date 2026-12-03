const REPLAY_WAIT_MS = [50, 100, 200, 400]

/**
 * Better Auth rotates a refresh token with a conditional update, so of two requests that redeem the same token at
 * the same moment, the one that loses the update fails with `invalid_grant` before the winner has stored the
 * response it replays within the reuse interval. A client that refreshes from two places at once (two tabs, a
 * retry after a timeout) would then lose its session. Retrying the loser shortly after reaches the replay path and
 * returns the same tokens the winner received; a token that is really invalid fails the same way each time.
 *
 * A request with a DPoP proof or a client assertion is not retried, since either can be used only once.
 */
export async function handleTokenRequestWithRefreshReplay(
  request: Request,
  handle: (request: Request) => Promise<Response>,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<Response> {
  if (request.method !== 'POST' || request.headers.has('DPoP')) return handle(request)
  const body = await request.text()
  const attempt = () => handle(new Request(request.url, { method: 'POST', headers: request.headers, body }))
  const form = new URLSearchParams(body)
  if (form.get('grant_type') !== 'refresh_token' || form.has('client_assertion')) return attempt()

  let response = await attempt()
  for (const ms of REPLAY_WAIT_MS) {
    if (!(await isInvalidGrant(response))) return response
    await wait(ms)
    response = await attempt()
  }
  return response
}

async function isInvalidGrant(response: Response): Promise<boolean> {
  if (response.status !== 400) return false
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { error?: string } | null
  return body?.error === 'invalid_grant'
}
