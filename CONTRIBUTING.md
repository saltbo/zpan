# Contributing

By participating in this project, you agree to abide by our [Code of Conduct](CODEOFCONDUCT.md).

## Setup

Prerequisites: Node.js 24+ (managed by [Volta](https://volta.sh/))

```sh
git clone git@github.com:saltbo/zpan.git
cd zpan
pnpm install
```

## Development

```sh
pnpm dev              # CF Workers mode with HMR (default, uses simulated local D1 bindings)
pnpm dev:node         # Node.js mode with HMR (SQLite, reads .dev.vars)
```

## Quality Gates

Every commit and PR must pass these checks. Husky enforces them on pre-commit.

```sh
pnpm lint             # Biome — lint + format check
pnpm typecheck        # TypeScript strict mode
pnpm test                 # Unit + integration tests (Node runtime, 90% coverage gate)
pnpm test:cf          # Integration tests (Cloudflare Workers runtime)
pnpm e2e              # Playwright E2E tests
```

The downloader in `cmd/` has its own Go gates, which CI runs from `cmd/`:

```sh
gofmt -l .            # Formatting; lists files that need gofmt -w
go fix -diff ./...    # Modernizations for the Go version in go.mod; apply with go fix ./...
bash scripts/test-coverage.sh   # Tests with the coverage threshold
```

### Test boundaries

- Backend unit tests use `*.test.ts`, run in Node, and must not create a database-backed application.
- Frontend unit and component tests use `*.test.ts(x)` and run in jsdom.
- Backend repository, HTTP, and application integration tests use `*.integration.test.ts`; CI runs HTTP/application and datastore/adapter boundaries independently.
- `*.cf-test.ts` is reserved for behavior that specifically needs D1, Workers bindings, or the Workers runtime.
- Pull requests run the whole desktop browser suite against the local Cloudflare runtime, in four shards, so a PR that breaks the E2E spec of a flow it changes cannot merge green. Tablet and mobile viewports run nightly.
- Tests must replace S3 and ZPan Cloud with local fakes; CI must not depend on staging services or credentials.

## Adding a Feature

1. **Write code** in the relevant directory (`server/`, `src/`, `shared/`)
2. **Write tests** — co-locate with source as `*.test.ts` (Node) or `*.cf-test.ts` (CF Workers)
3. **Run checks** — `pnpm lint && pnpm typecheck && pnpm test && pnpm test:cf`
4. **Coverage** — new code must maintain 90%+ line coverage on `server/`
5. **Commit** — use [Conventional Commits](https://www.conventionalcommits.org) (`feat:`, `fix:`, `docs:`, etc.)
6. **PR** — target the `main` branch
7. **Preview verification** — every PR must be verified in the preview environment (see below)

### OAuth scope metadata

Every scope published by ZPan must have an explicit English and Chinese description in
`shared/oauth-scope-metadata.ts`. Do not generate permission copy from the scope name and do not add an unmapped
scope as a temporary fallback. `shared/oauth-scope-metadata.test.ts` must continue to prove that the canonical scope
registry and both descriptions are complete. UI surfaces must show the raw scope value alongside its description;
an unexpected runtime scope must be identified as missing metadata rather than presented as a normal translation.

## Preview Verification

Every PR that touches UI or API behavior **must** be verified in the Cloudflare Workers preview environment before merging. The verification report **must** be posted as a PR comment — a PR without a verification comment cannot be merged.

Cloudflare Workers Builds deploys non-production branches with `pnpm deploy:preview` after `pnpm build`. Each branch has a Worker Preview URL posted on its PR. `main` deploys production. See [Worker Previews](docs/deploy/worker-previews.md).

Before merging, the reviewer **must** verify in the preview environment and post a PR comment with:
   - **Evidence appropriate to the change**:
     - For intentional visual changes (layout, styling, component presentation, responsive behavior, or a new UI surface), include screenshots covering the golden path and relevant edge cases.
     - For API changes and non-visual UI behavior changes (such as data binding, validation, submission, or explanatory copy that does not change the visual design), screenshots are optional; include direct preview or executable evidence instead.
   - **What was tested** (e.g. "Switched theme to dark, changed language to Chinese, verified password mismatch error")
   - **Verdict** — approve or request changes

A code-review-only approval (reading the diff without visiting the preview) is **not sufficient** to merge.

### Background jobs

Previews run no background jobs: they consume no Queue messages ([Preview limitations](docs/previews.md#preview-limitations)), so `[previews.vars]` in `wrangler.toml` sets `ZPAN_ARCHIVE_JOBS_ENABLED = "false"`. The API then refuses to create jobs, and the file manager hides the archive and media library actions. A change to a job type registered in `JOB_PROCESSORS` (`server/usecases/background-job.ts`) — `archive_compress`, `archive_extract`, `media_library_scan`, `torrent_verify` — is proved on the Workers runtime through the E2E harness instead. The harness runs the app on the local Workers runtime with its queue consumer, a fake ZPan Cloud, and an S3 mock:

```sh
E2E_RUNTIME=cf pnpm e2e <spec>.spec.ts --project=desktop   # archive jobs: pnpm e2e:archive:cf
```

The spec drives the job from the UI to its finished result; when no spec covers the job, the PR adds one. Consumer behavior a browser cannot observe goes in a `*.cf-test.ts`. The verification comment states that previews cannot run the job, and gives the command, the spec, and its result, as [#589](https://github.com/saltbo/zpan/pull/589) did. The rest of the change is still verified on the preview.

### Preview environment details

- All PRs share one staging D1 database (`zpan-db-preview`) — data persists across deployments
- A dev storage backend is pre-configured, so file upload works out of the box
- The staging test license unlocks Pro features on every preview without a manual refresh: a preview reports its host to staging Cloud on its first licensing read, and renews the shared certificate when it has expired. Within a minute of another preview's refresh it waits for the next minute, so reload Admin → Licensing if it shows no unlocked features
- If you need a clean state, coordinate with maintainers

### Staging test accounts

A shared test account is available on the staging database for preview verification:

| Field | Value |
|-------|-------|
| Email | `reviewer@zpan.dev` |
| Password | `zpan-staging-reviewer-2026` |

Use this account for UI regression testing in preview deployments. **Do not change the password** — other contributors depend on it.

For admin feature testing, use the dedicated non-production preview admin account:

| Field | Value |
|-------|-------|
| Email | `admin@zpan.space` |
| Password | Private maintainer `DEV_ADMIN_PASSWORD` value |

Use this account only in the staging/preview environment. **Do not commit, post, or use the password for production.**

If the staging admin account is missing, demoted, or the password stops working, a maintainer can repair it without touching production:

```sh
pnpm seed:preview-admin
```

The command reads `DEV_ADMIN_PASSWORD` from the shell environment or the gitignored local `.dev.vars` file, then targets
`zpan-db-preview` with `--config wrangler.preview-migrations.json --remote` and upserts only `admin@zpan.space`.
To rotate the shared preview password intentionally, run the same command with the new non-production
`DEV_ADMIN_PASSWORD` value and update the private maintainer credential source in the same change.

### Media data

The reviewer account holds a scraped movie (*Big Buck Bunny*) and a TV show with episodes (*ZPan Preview Series*),
each with poster and fanart, under `Preview Media`. Check a Movies or TV change against them on the preview: the
Movies and TV Shows pages, the movie sheet, and the show page with its seasons. Only a downloader can write media
metadata, so if they are missing, recreate them through a preview:

```sh
pnpm seed:preview-media --url https://<branch>-zpan.saltbo.workers.dev
```

The command acts as a temporary downloader approved by `admin@zpan.space` (`DEV_ADMIN_PASSWORD`, as above), uploads
the files and sets their metadata through the task upload token, and then deletes the downloader. It refuses any
host other than a branch preview or `localhost`, and does nothing when the items are already there. The video
files are placeholders, so playback is not testable with them.

## Database Migrations

Schema is defined in `server/db/schema.ts` and `server/db/auth-schema.ts`.

```sh
pnpm db:generate                            # Generate migration SQL after schema changes
pnpm db:migrate:node                        # Apply migrations (Node/SQLite)
pnpm db:migrate:d1                          # Apply migrations (D1 local)
wrangler d1 migrations apply zpan-db --remote  # Apply migrations (D1 production)
```

To reset local databases with seed data (admin user + dev storage):

```sh
pnpm db:reset                # Reset local Workers D1
pnpm db:reset:node           # Reset Node database (.local/node/zpan.db)
pnpm db:reset:d1             # Reset D1 local database (.wrangler)
```

Migration files live in `migrations/` at project root. Always commit them.

Create every migration with `pnpm db:generate`, never by writing the `.sql` file or its `migrations/meta/_journal.json` entry by hand. The migrator orders migrations by the journal's `when` timestamp, so a hand-written entry with a guessed timestamp can sort before migrations a database has already applied. That database then skips it silently, while CI, which starts empty, still passes. If drizzle-kit fails for lack of a TTY, pass `--name` or set `CI=true` instead.

### Storage usage backfill

After applying the migration that creates `storage_usage_breakdowns`, run the storage usage backfill once. The command is a dry run unless `--apply` is present.

```sh
pnpm storage:backfill -- --d1 zpan-db --remote
pnpm storage:backfill -- --d1 zpan-db --remote --apply

pnpm storage:backfill -- --sqlite .local/node/zpan.db
pnpm storage:backfill -- --sqlite .local/node/zpan.db --apply
```

The backfill recalculates all eight storage categories from `matters` and `image_hostings`. It is an operator command, not part of the application runtime or deployment lifecycle.

### Storage enabled/status backfill

After applying migrations 0066 through 0069, convert legacy storage status values into
the `enabled` flag and the `unknown`/`healthy`/`unhealthy` health model:

```sh
pnpm storage-status:backfill -- --d1 zpan-db --remote
pnpm storage-status:backfill -- --d1 zpan-db --remote --apply

pnpm storage-status:backfill -- --sqlite .local/node/zpan.db
pnpm storage-status:backfill -- --sqlite .local/node/zpan.db --apply
```

Run this once before deploying the application version that reads health status.

### Turso (libSQL) migrate path

When deploying the Node/Docker image against a Turso (libSQL) database, set `TURSO_DATABASE_URL` (and `TURSO_AUTH_TOKEN` for remote URLs) before running `db:migrate:node`. `drizzle.config.ts` detects the env var and switches to the `turso` dialect automatically:

```sh
TURSO_DATABASE_URL=libsql://your-db.turso.io \
TURSO_AUTH_TOKEN=your-token \
pnpm db:migrate:node
```

For local libSQL files the token can be omitted:

```sh
TURSO_DATABASE_URL=file:./zpan.db pnpm db:migrate:node
```

Migrations run automatically at Docker container startup when `TURSO_DATABASE_URL` is set. The [Docker guide](https://zpan.space/docs/deployment/docker/) covers the full Docker and Turso setup.

## Deployment

Primary target is Cloudflare Workers. Node.js (Docker) is the backup runtime.

```sh
pnpm build            # Build frontend to dist/
pnpm deploy           # Build + deploy to Cloudflare Workers
```

## Project Structure

```
zpan/
├── server/               # Hono API (routes, middleware, auth, platform abstraction)
├── src/                  # React frontend (TanStack Router, shadcn/ui)
├── shared/               # Shared types, Zod schemas, constants
├── workers/              # Cloudflare Workers entry
├── spec/                 # Gherkin behavior specs traced to tests
├── docs/adr/             # Architecture decision records
├── skills/               # Source for Agent Skills distributed by ZPan
├── public/.well-known/agent-skills/ # Generated Skill discovery index and archives
├── migrations/           # D1/SQLite migrations (drizzle-kit generated, wrangler managed)
├── wrangler.toml         # Cloudflare Workers config
└── biome.json            # Lint + format config
```

### Specs, designs, and Agent Skills

Product behavior lives only in `spec/*.feature`; see [spec/README.md](spec/README.md)
for scenario and test traceability. Why the project is built the way it is lives in
`docs/adr/`. Proposals and unbuilt plans are GitHub issues, not Markdown files.

`skills/<skill-name>/` contains the canonical source for Agent Skills published
by ZPan, including `SKILL.md` and optional agent metadata. These are product
artifacts; development-assistant skills installed locally belong in the ignored
`.agents/` or `.claude/skills/` directories.

After changing a published Skill, run `pnpm agent-skills:build` and commit its
updated discovery index and archive under `public/.well-known/agent-skills/`.
Do not edit these generated files directly. `pnpm agent-skills:check` verifies
that they match the source; public discovery and archive URLs stay stable when
source directories move.

## Financial Contributions

We welcome financial contributions on our [Open Collective](https://opencollective.com/zpan).

## Contributors

Thank you to all the people who have already contributed to ZPan!

<a href="https://github.com/saltbo/zpan/graphs/contributors"><img src="https://opencollective.com/zpan/contributors.svg?width=890" /></a>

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

### Local Pro testing

License keys are hardcoded (see [ADR 17](docs/adr/0017-license-keys-are-hardcoded-with-fixed-scopes.md));
there is no setting to trust another key. To test Pro/Business features locally,
run a local ZPan Cloud that signs with the builtin **dev** key:

1. In `zpan-cloud/.dev.vars`, set `LICENSE_SIGNING_KEY` to the dev secret whose
   public half is the `dev` entry in `server/domain/license-keys.ts` (ask a
   maintainer; never commit it). To rotate it, run `pnpm exec tsx scripts/gen-keypair.ts`
   in zpan-cloud, keep the secret in `.dev.vars`, and replace the `dev` public key here.
2. Run Cloud on a loopback origin (e.g. `http://localhost:5186`) and set
   `ZPAN_CLOUD_URL` to that origin in ZPan's `.dev.vars`.
3. Open ZPan on `localhost`, `127.0.0.1` or `[::1]` and pair from the admin
   licensing page.

Dev-key certificates are accepted only with a loopback issuer and loopback hosts;
staging-key certificates only for `<label>.saltbo.workers.dev` Preview hosts.
