# 4. Support many runtimes with one SQLite-family schema and fork-based deploys

Status: accepted (2026-04-22). Delivered with v2.5.0.

## Decision

Cloudflare Workers is the primary target. Docker and Node, AWS Lambda, Vercel, Netlify, Azure Functions and Google Cloud Run are supported through thin Hono adapters in `server/entry-*.ts`. Every target runs the same `drizzle-orm/sqlite-core` schema and migrations: D1 on Workers, a SQLite file or Turso (libSQL) everywhere else.

Each target ships one platform-native template in `deploy/<target>/` and a GitHub Actions workflow. The user forks the repo, adds secrets and pushes. The workflow checks out the latest upstream release, creates missing resources, applies migrations, generates `BETTER_AUTH_SECRET` on first deploy and deploys. Bucket credentials are never workflow secrets. They are stored in the `storages` table and set in the admin UI.

Out of scope: a Postgres or MySQL dialect, native Azure Blob or Google Cloud Storage drivers, Edge runtimes and WASM hosts, and a unified IaC layer such as SST, Pulumi or Terraform.

## Why

- libSQL is SQLite, so there is no dialect work and no second schema to keep in step. Its HTTP protocol avoids connection-pool exhaustion under serverless concurrency.
- One Turso database serves every deployment a user owns, with a free tier that needs no credit card.
- One-click deploy buttons cannot create the Turso database, apply migrations, generate secrets or follow upstream releases. A workflow can.
- Platform-native templates are better documented and easier to fork than an abstraction over all of them.
- Azure Blob and GCS are not S3-compatible. Users on those clouds bring an external S3 bucket, which keeps the storage layer S3-only.

## Consequences

- Turso is a third-party service. Its outage takes down every non-Workers deployment that uses it. Docker can keep a local SQLite file.
- Users who already run Postgres (Neon, Aurora, Supabase) cannot use it. Supporting them means a second dialect and a permanent dual-schema cost.
- Regions with poor Turso latency, such as mainland China clouds, are not served until a different database option exists.
- Every target is officially maintained, so each needs its template, workflow, deployment guide on zpan.space and a CI smoke test.
