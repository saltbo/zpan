# 17. License keys are hardcoded and each is limited to an issuer and a host scope

Status: accepted (2026-11-13). Delivered in #604.

## Decision

ZPan verifies Cloud entitlement certificates (PASETO v4) locally, against keys written in `server/domain/license-keys.ts`. No environment variable or runtime setting adds or replaces a key. Each key has a fixed scope: the production key is valid only for its own issuer and the exact hosts the certificate lists, the staging key only for single-label hosts under `saltbo.workers.dev`, and the dev key only for loopback origins.

A certificate is valid only when its signature verifies with a builtin key, its issuer equals that key's issuer and the configured Cloud origin, and every listed host is well formed and inside the key's host scope. Hosts match exactly. There are no wildcards, and a `hostPolicy` claim is ignored.

Tests trust throwaway keys only through a test helper, and production code never imports it.

## Why

- A configurable trust root is a way to forge a license. A self-hoster who controls the environment could trust their own key.
- A scope on the key keeps a leaked or misused staging or dev key from unlocking production hosts.
- Exact matching leaves no pattern that a certificate could stretch to cover hosts it was not issued for.

## Consequences

- Rotating a key ships in two releases. The new key is added first, Cloud switches its signing key, and the old key is removed once the old certificates have expired, about 24 hours later.
- Worker Previews share one staging binding, so a preview that finds the certificate valid but missing its host refreshes it, reporting its own origin, and the key's staging scope confines those hosts.
