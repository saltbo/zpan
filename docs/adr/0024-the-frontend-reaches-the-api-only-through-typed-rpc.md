# 24. The frontend reaches the API only through the typed RPC client

Status: accepted (2026-04-10).

## Decision

`src/` calls ZPan's own API through the Hono RPC client built in `src/lib/rpc.ts` from the server's route types, never with `fetch` and a hand-written path. Request and response types come from `shared/` (`@shared/types`, `@shared/schemas`, `@shared/constants`), the one place both sides import them from. `src/` and `server/` never declare their own copy of a shared type.

`fetch` is used only where the RPC types cannot reach: presigned object-storage URLs, third-party URLs, Better Auth's `/api/auth/*` routes, which are not part of the route types, and multipart bodies the RPC client cannot send, such as the branding upload.

## Why

- A renamed route, a changed method or a changed payload fails `pnpm typecheck` instead of failing in a browser.
- One definition of each type keeps the server's validation and the UI's expectations from drifting apart.

## Consequences

- A new endpoint is usable from the frontend only after its route type is exported and added to the client in `src/lib/rpc.ts`.
- Every wrapper added to `src/lib/api.ts` comes with a test in `src/lib/api.test.ts` that checks its path, method, payload, success and `ApiError` failure. Codecov rejects uncovered lines in that file.
