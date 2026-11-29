# 9. Layer the server as domain, usecases, adapters and http, and enforce it

Status: accepted (2026-06-13). Delivered by the clean architecture migration.

## Decision

`server/` has four layers. `domain/` holds pure rules and imports only `domain/` and `shared/`. `usecases/` holds business workflows, takes `deps` as its first argument, and reaches persistence and external services only through port interfaces in `usecases/ports/`. `adapters/` implements the ports: `repos/` (Drizzle), `gateways/` (S3, email, zip, queues) and `providers/` (HTTP API clients). `http/` holds thin Hono routes that take their dependencies from `c.get('deps')`. `composition.ts` is the only place adapters are built into the `Deps` object.

`pnpm lint:arch` (dependency-cruiser, run in CI) enforces it: no circular imports, usecases never import adapters, http, db, composition, Hono, Drizzle or Better Auth, adapters never import http, http never imports adapters, and Drizzle and the schema are imported only in `adapters/repos/` and `db/`. `platform/` (owns the `Database` driver type), `auth.ts` (Better Auth owns its tables) and the test harness are the only permanent exceptions. `shared/` imports nothing from `server/` or `src/`, and `src/` and `server/` never import each other.

## Why

- Routes had grown their own workflows and queries, so the same rule lived in several places and could not be tested without HTTP.
- A rule that only a document states erodes. The lint rule keeps the layout true with zero exemptions.
- One composition root lets tests replace a single port instead of spying on modules across a boundary.
- The same app has to run on Workers, Node and other serverless targets. Keeping runtime code in `platform/` and entry files keeps business logic from forking.

## Consequences

- A new resource needs a port, a repo, a `Deps` entry and a composition line before a route can use it.
- Tests fake a port through `testApp.deps.<x>`.
- `middleware/` and `lib/` stay outside the layers: Hono delivery code and framework-free utilities.
- Adding an exception to `drizzle-only-in-repos` is a decision to record, not a lint tweak.
