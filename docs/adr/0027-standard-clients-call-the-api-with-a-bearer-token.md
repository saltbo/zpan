# 27. Standard OAuth clients call the API with a Bearer token bound to one workspace

Status: accepted (2026-12-02). Answers #891. Amends [ADR 14](0014-agents-get-one-workspace-per-token.md). Standards: OAuth 2.1, RFC 6750, 8707, 9396, 9449, 9728.

## Decision

An ordinary web application connects to ZPan the way it connects to a cloud drive. It registers dynamically with the authorization code and refresh token grants and a client secret, runs the code flow with PKCE, and calls `/api` with `Authorization: Bearer`. It needs no key set, actor assertion, token exchange or DPoP.

Every access token stays bound to exactly one workspace, as ADR 14 decided. What a client may do at consent depends on its registration, not on the shape of its request:

- A client without the token-exchange grant is granted exactly one workspace per connection. To reach another workspace, it connects again, the way an application adds a second account: every authorization shows the consent page, where the user picks a workspace and the scopes for that connection, and the new workspace joins the client's grant, so earlier connections keep working. Better Auth keeps one consent per client with one set of scopes, so skipping the page would let a connection combine one workspace with scopes the user granted for another; `prompt=none` from such a client therefore ends in `consent_required`.
- A client with the token-exchange grant is an Agent broker. Its user may grant several workspaces, and a new consent replaces that set. It exchanges the grant for DPoP-bound tokens of one workspace each, as ADR 14 describes. Only these tokens carry `act`, which the API then requires and audits; the broker's own tokens never reach the API.
- A request that asks only to sign the user in grants no workspace and receives an opaque token the API rejects.

A generic client sends neither `resource` nor `authorization_details`. When a request asks for an API scope, ZPan defaults `resource` to the API and `authorization_details` to one workspace the user picks at consent, so the code grant yields a JWT for the API. The token's audience and issuer both come from `BETTER_AUTH_URL`.

DPoP is a choice each client makes when it registers (`dpop_bound_access_tokens`). A token bound to a DPoP key is refused as a Bearer token. The protected resource metadata therefore advertises Bearer in the header and no global DPoP requirement.

A rotated refresh token returns the same response for 10 seconds, so a client refreshing from several isolates at once keeps its connection. Better Auth fails the request that loses the rotation at the same moment, so ZPan retries it briefly until the winner's response can be replayed.

## Why

- The broker chain asked an ordinary application to host a key set and sign actor assertions for an Agent it does not have, and to sign a DPoP proof for every request. Standard clients and libraries do neither, so no ordinary application could use the API.
- Binding a token to one workspace keeps the limit ADR 14 chose for a leaked credential. One connection per workspace keeps it without a narrowing step that generic clients do not perform.
- A broker's request for a multi-workspace grant also carries a workspace entry without an identifier, so only the registration can tell a broker from an ordinary client.

## Consequences

- One grant for several workspaces, narrowed to one when the refresh token is redeemed (RFC 9396 `authorization_details` on the token request), is a possible later option. It is not built.
- The user can revoke an ordinary application's connection to an individual workspace. The grant loses that workspace and its access tokens, refresh chains, and pending authorization codes stop working. Revoking the application removes the entire grant and invalidates credentials for every workspace. A broker's grant is revoked as a whole.
- Better Auth keeps one consent per client and user. Ordinary clients keep a connection ID with each new workspace entry. The authorization code, refresh chain and signed access token carry that ID. Reconnecting creates a new ID, so credentials from a revoked connection stay invalid even when the user reconnects within the same second. Existing connections with no ID keep working until revoked.
- Each connection's refresh tokens are one family, named by the authorization code its chain started from (RFC 9700 §4.14). Reusing a spent refresh token, or presenting a revoked one, revokes that connection's chain and leaves the client's other connections working (#894). Better Auth keys the family by client and user, so the patch narrows it to the authorization code whenever the refresh token carries one.
