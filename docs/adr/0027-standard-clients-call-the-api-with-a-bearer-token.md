# 27. Standard OAuth clients call the API with a Bearer token bound to one workspace

Status: accepted (2026-12-02). Answers #891. Amends [ADR 14](0014-agents-get-one-workspace-per-token.md). Standards: OAuth 2.1, RFC 6750, 8707, 9396, 9449, 9728.

## Decision

An ordinary web application connects to ZPan the way it connects to a cloud drive. It registers dynamically with the authorization code and refresh token grants and a client secret, runs the code flow with PKCE, and calls `/api` with `Authorization: Bearer`. It needs no key set, actor assertion, token exchange or DPoP.

Every access token stays bound to exactly one workspace, as ADR 14 decided. What a client may do at consent depends on its registration, not on the shape of its request:

- A client without the token-exchange grant is granted exactly one workspace. To reach another workspace, it connects again, the way an application adds a second account.
- A client with the token-exchange grant is an Agent broker. Its user may grant several workspaces, and it exchanges that grant for DPoP-bound tokens of one workspace each, as ADR 14 describes. Only these tokens carry `act`, which the API then requires and audits.
- A request that asks only to sign the user in grants no workspace and receives an opaque token the API rejects.

A generic client sends neither `resource` nor `authorization_details`. When a request asks for an API scope, ZPan defaults `resource` to the API and `authorization_details` to one workspace the user picks at consent, so the code grant yields a JWT for the API. The token's audience and issuer both come from `BETTER_AUTH_URL`.

DPoP is a choice each client makes when it registers (`dpop_bound_access_tokens`). A token bound to a DPoP key is refused as a Bearer token. The protected resource metadata therefore advertises Bearer in the header and no global DPoP requirement.

A rotated refresh token returns the same response for 10 seconds, so a client refreshing from several isolates at once keeps its connection.

## Why

- The broker chain asked an ordinary application to host a key set and sign actor assertions for an Agent it does not have, and to sign a DPoP proof for every request. Standard clients and libraries do neither, so no ordinary application could use the API.
- Binding a token to one workspace keeps the limit ADR 14 chose for a leaked credential. One connection per workspace keeps it without a narrowing step that generic clients do not perform.
- A broker's request for a multi-workspace grant also carries a workspace entry without an identifier, so only the registration can tell a broker from an ordinary client.

## Consequences

- One grant for several workspaces, narrowed to one when the refresh token is redeemed (RFC 9396 `authorization_details` on the token request), is a possible later option. It is not built.
- Revoking a grant in ZPan makes its Bearer tokens fail on the next request, as it does for DPoP tokens.
