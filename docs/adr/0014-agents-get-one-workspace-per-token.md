# 14. Agents get one workspace per token, and roles are checked at request time

Status: accepted (2026-08-01). Amended by [ADR 27](0027-standard-clients-call-the-api-with-a-bearer-token.md), which lets standard clients call the API with a Bearer token. Standards: OAuth 2.1, RFC 7591, 7592, 8693, 8707, 9126, 9396, 9449.

## Decision

ZPan is both an OAuth authorization server and the protected resource for its own API. An external Agent platform registers a client dynamically. A user approves a subject grant for their account, which may cover several workspaces. The platform exchanges that grant (RFC 8693) for a short-lived token bound to a DPoP key and to exactly one workspace, and the Agent calls the API with it.

Three independent dimensions decide what a request may do. The scope says which operations are allowed. The RFC 9396 `authorization_details` entry of type `https://zpan.space/authorization-details/workspace` says which workspace is affected. The user's current site and workspace roles apply resource-local limits. A scope never bypasses a role check, and roles are read at request time, so a membership or admin change takes effect before the token expires.

Authentication only establishes the credential and the actor. Session cookies, API keys, OAuth tokens and service credentials all enter the same route policy evaluator.

The public OpenAPI document admits a Better Auth operation only through an explicit registry entry that names its source path, public path, operation id, tags and security policy. Today that is the device-flow code and token operations.

## Why

- A token for one workspace limits what a leaked Agent credential can reach, while one consent still lets the user connect several workspaces.
- Reading roles live avoids a window in which a removed member or demoted admin keeps access through an unexpired token.
- Standard `security` declarations and the discovery endpoints let a generic controller operate ZPan with no ZPan-specific schema. Workspace and role constraints stay enforced on the server instead of published in a private format.
- Admitting plugin operations one by one keeps an upgrade of Better Auth from silently widening the public API.

## Consequences

- The resource middleware rejects a token with zero or several workspace details.
- Consent is keyed by user and client. Revoking a grant deletes its tokens and refresh families and records the JTI of an exchanged token until it expires.
- Authorization requests should be pushed (RFC 9126) and open the authorize endpoint with only the returned `request_uri`. Direct parameters still work for compatible clients.
- File bytes still go straight to S3 through presigned URLs. When quota runs out the create-object response is an x402 payment challenge.
