# CLAUDE.md

## Project Overview

ZPan v2 is an open-source, S3-native file hosting platform written in TypeScript. Cloudflare Workers is the primary deployment target, Node.js (Docker) is backup.

Core architecture: clients upload directly to S3-compatible storage via presigned URLs, bypassing server bandwidth.

## Key Context

- Single package: `server/` (Hono API), `src/` (React SPA), `shared/` (types/schemas)
- CF Workers: `workers/bootstrap.ts` (CF Workers + D1) and `server/entry-node.ts` (Node + SQLite)
- Tests are co-located: `*.test.ts` (Node), `*.cf-test.ts` (CF Workers)
- Migrations: drizzle-kit generates SQL → wrangler manages D1 state

## Docs Index

- [CONTRIBUTING.md](CONTRIBUTING.md) — setup, commands, quality gates, migration workflow, deployment
- [docs/architecture.md](docs/architecture.md) — system architecture, tech decisions, platform abstraction
- [spec/README.md](spec/README.md#positioning) — product positioning: what ZPan does and does not do
- [UX.md](UX.md) — interaction rules every page follows: surfaces, forms, lists, states, global controls
- [DESIGN.md](DESIGN.md) — visual tokens and style
- [docs/design/upload-policies.md](docs/design/upload-policies.md) — proposed selector-based upload placement policies for multiple storage backends
- [docs/design/media-library.md](docs/design/media-library.md) — media library folders, the <library>/library.json JSON Feed index, fingerprint sweep, scan job, downloader TMDB scraping into file metadata, Movies and TV views, Pro/Business gating
- [docs/design/torrents.md](docs/design/torrents.md) — Torrents: one copy per infoHash under `bt/`, a per-workspace Torrents list, one downloader upload path with optional scraping, instant transfer, piece verification, StremThru Store API
- [docs/design/downloader-wake.md](docs/design/downloader-wake.md) — downloader heartbeat pacing and the Durable Object wake socket that rings downloaders when work arrives
- [docs/adr/](docs/adr/) — architecture decision records
- [docs/design/oauth-server.md](docs/design/oauth-server.md) — OAuth, CI API keys, protocol-neutral authorization, Restish credential handling, and future Agent Auth compatibility
- [ROADMAP.md](ROADMAP.md) — release plan (v2.0–v2.10), editions
- [docs/roadmap/](docs/roadmap/) — per-version technical specs (v2.0.md–v2.9.md)
- [docs/design/license-key-trust.md](docs/design/license-key-trust.md) — hardcoded license keys, per-key issuer/host scopes, exact host matching, local Pro testing
- [docs/design/spaces-quota-sharing.md](docs/design/spaces-quota-sharing.md) — spaces/quota/sharing design decisions (team billing, allocation, cross-space transfer, no per-item ACL)

## Handbook

Types: cf-workers, docker-service, go-cli
Stage: live
Facts: production https://drive.zpan.space; D1 database zpan-db (staging zpan-db-preview, shared by every preview); downloader agent and CLI in `cmd/`
Preview: each PR gets https://<branch>-zpan.saltbo.workers.dev, posted on the PR by Cloudflare Workers Builds
Exceptions: none

## CONTRIBUTING.md Compliance

All processes defined in [CONTRIBUTING.md](CONTRIBUTING.md) are mandatory. Every PR must follow them exactly — including preview verification before merge. No exceptions.

## Full-Stack Thinking

This is a full-stack project. When implementing a feature or fixing a bug, think end-to-end across frontend and backend. Don't limit yourself to only changing the frontend or only changing the backend — do what's correct for the problem. If the backend API is wrong, fix the backend. If the frontend approach is wrong, fix the frontend. If a feature needs both, change both. Always consider the full request lifecycle: URL → route → API → service → DB → response → UI.

## Commit Convention

Conventional Commits (`feat:`, `fix:`, `docs:`, etc.). PRs target `main`.

## Pre-commit Hooks

Husky runs `pnpm typecheck` + lint-staged (biome auto-fix) on every `git commit`. **Never** bypass with `--no-verify`. **Never** run `pnpm install --ignore-scripts` — the `prepare` script must run so hooks are installed. If a hook fails, fix the underlying issue and re-commit.

## API Client (Hono RPC)

The frontend **must** use Hono RPC client for all API calls. **Never** use raw `fetch()` with hardcoded URL strings.

```typescript
// ✅ Correct — type-safe, compile-time path validation
import { hc } from 'hono/client'
import type { AppType } from '@server/app'
const client = hc<AppType>('/')
const res = await client.api.admin.storages.$get()

// ❌ Wrong — hardcoded path, no type safety
const res = await fetch('/api/admin/storages')
```

Exception: `uploadToS3()` calls external S3 presigned URLs, not our API — raw `fetch` is OK there.

## Types

All shared types live in `shared/`. **Never** create duplicate type definitions in `src/` or `server/`. Import from `@shared/types` and `@shared/constants`.

## Migrations

**Always** generate migrations with `pnpm db:generate` (drizzle-kit). **Never** hand-author the `.sql` file or the `migrations/meta/_journal.json` entry.

Why: drizzle-kit migrator orders migrations by the `when` timestamp in `_journal.json`. Hand-written entries with guessed timestamps break the ordering silently — drizzle sees the new migration's `when` as older than the last applied one and skips it, leaving dev databases out of sync while CI (which starts from empty) passes cleanly. Past incident: v2.3.0 T1/T2 shipped journal entries with `when = 1745000000000` (April 2025) while the last applied migration was `when = 1776200000000` (March 2026); every developer already at 0009 silently missed 0010/0011.

If `drizzle-kit generate` errors about TTY in CI, **fix the CI invocation** (pass `--name`, set `CI=true`, or run it outside CI) — do **not** fall back to hand-writing the journal.

## Frontend API Wrappers

**Every new function added to `src/lib/api.ts` must have a corresponding test added to `src/lib/api.test.ts` in the same PR.** Codecov rejects PRs where `src/lib/api.ts` gains uncovered lines. For each wrapper, assert: correct RPC path and method, payload shape, success path resolves, error path throws `ApiError`. Follow the pattern already established for `listShares`/`getShare`/`deleteShare`/`listNotifications`/etc.

## Local runtime and database selection

`pnpm dev` runs Cloudflare Workers locally. Copy `.dev.vars.example` to `.dev.vars`
and fill in development credentials. Bindings are simulated locally in `.wrangler/state/`;
there is no `env.local`. Never add `remote: true` for ordinary local development.

- `pnpm db:migrate`: migrate local Workers D1.
- `pnpm db:query --command "SELECT name FROM sqlite_master WHERE type='table'"`: query the same local D1.
- Node is opt-in via `pnpm dev:node`; its database lives in `.local/node/`.
- `pnpm db:migrate:node`: migrate Node SQLite (or explicitly configured Node database).

Agents: first identify the running runtime. For the default Workers server, use
`pnpm db:query`; never inspect a root-level `.db` file or Node SQLite as evidence
about Workers data. Do not select an arbitrary `.sqlite` file from Wrangler state.
Explicit `DATABASE_URL` overrides apply only to Node; Docker volume paths are preserved.
Stop local servers before clearing `.wrangler/state/`, then run `pnpm db:migrate`.
